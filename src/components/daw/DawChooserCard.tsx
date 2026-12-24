import { type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME, ROW_SELECTION_CLASS_NAMES, type RowChoice } from './rowState';

// The lamp is drawn before the content, so the row lays out as a flex row. The dot's 5px top margin centres it
// on the 11px title line, which sits 8px down the row's padding.
const MULTI_SELECT_LAMP_CLASS_NAME = 'daw-lamp flex items-start before:mt-[5px]';

type DawChooserCardProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> &
    RowChoice & {
        title: ReactNode;
        description?: ReactNode;
        startSlot?: ReactNode;
        endSlot?: ReactNode;
        badge?: ReactNode;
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
    selection = 'none',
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
            'my-px w-full rounded-sm text-left transition-all',
            // A card that cannot be used now takes the quiet look: every part turns quiet, and a chosen card keeps its
            // fill and the label colour of a value.
            'cursor-pointer daw-key-quiet disabled:pointer-events-none',
            compact ? 'px-2 py-2' : 'px-3 py-3',
            selection === 'multi-select' ? MULTI_SELECT_LAMP_CLASS_NAME : '',
            active
                ? cn(ROW_SELECTION_CLASS_NAMES[selection].selected, 'daw-quiet-chosen')
                : cn(ROW_SELECTION_CLASS_NAMES[selection].idle, HOVER_ROW_CLASS_NAME),
            FOCUS_ROW_CLASS_NAME,
            dimmed ? 'text-text-tertiary' : '',
            className
        )}
        {...props}
    >
        <Row align="start" gap={2.5} className="min-w-0 flex-1">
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
