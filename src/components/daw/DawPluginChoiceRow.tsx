import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from './rowState';

type DawPluginChoiceRowProps = {
    title: ReactNode;
    subtitle?: ReactNode;
    detail?: ReactNode;
    startSlot?: ReactNode;
    endSlot?: ReactNode;
    active?: boolean;
    onPress?: () => void;
    className?: string;
    role?: string;
    'aria-selected'?: boolean;
    'aria-label'?: string;
};

export const DawPluginChoiceRow = ({
    title,
    subtitle,
    detail,
    startSlot,
    endSlot,
    active = false,
    onPress,
    className,
    role,
    'aria-selected': ariaSelected,
    'aria-label': ariaLabel,
}: DawPluginChoiceRowProps): ReactElement => {
    const content = (
        <>
            {startSlot ? <div className="shrink-0">{startSlot}</div> : null}
            <div className="min-w-0 flex-1">
                <Row justify="between" gap={2}>
                    <span className="truncate text-xs">{title}</span>
                    {detail ? <span className="shrink-0 text-caption text-muted-foreground">{detail}</span> : null}
                </Row>
                {subtitle ? <div className="text-caption leading-4 text-muted-foreground">{subtitle}</div> : null}
            </div>
            {endSlot ? <div className="shrink-0">{endSlot}</div> : null}
        </>
    );

    const sharedClassName = cn(
        'px-3 py-2 text-left transition-all',
        active ? PICK_ONE_ROW_CLASS_NAMES.selected : cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME),
        className
    );

    if (onPress) {
        return (
            <Row
                as="button"
                type="button"
                gap={3}
                className={sharedClassName}
                onClick={onPress}
                role={role}
                aria-selected={ariaSelected}
                aria-label={ariaLabel}
            >
                {content}
            </Row>
        );
    }

    return (
        <Row gap={3} className={sharedClassName} role={role} aria-selected={ariaSelected} aria-label={ariaLabel}>
            {content}
        </Row>
    );
};
