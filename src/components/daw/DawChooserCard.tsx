import { type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    FOCUS_ROW_CLASS_NAME,
    hoverRowClassName,
    ROW_SELECTION_CLASS_NAMES,
    type RowChoice,
    type RowSelection,
} from './rowState';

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

type ChooserCardSurface = {
    active: boolean;
    selection: RowSelection;
    compact: boolean;
    dimmed: boolean;
    className: string | undefined;
};

const chooserCardSurfaceClassName = ({ active, selection, compact, dimmed, className }: ChooserCardSurface): string => {
    const selectedClassName = cn(ROW_SELECTION_CLASS_NAMES[selection].selected, 'daw-quiet-chosen');
    const idleClassName = cn(ROW_SELECTION_CLASS_NAMES[selection].idle, hoverRowClassName(selection));

    return cn(
        'my-px w-full rounded-sm text-left transition-all',
        // A card that cannot be used now takes the quiet look: every part turns quiet, and a chosen card keeps its
        // fill and the label colour of a value.
        'cursor-pointer daw-key-quiet disabled:pointer-events-none',
        FORCED_EDGE_CLASS_NAME,
        // No border: its pixel is padding, so the inset shadow reaches the top edge and the size is unchanged.
        compact ? 'px-[9px] py-[9px]' : 'px-[13px] py-[13px]',
        selection === 'multi-select' ? MULTI_SELECT_LAMP_CLASS_NAME : '',
        active ? selectedClassName : idleClassName,
        FOCUS_ROW_CLASS_NAME,
        dimmed ? 'text-text-tertiary' : '',
        className
    );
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
        className={chooserCardSurfaceClassName({ active, selection, compact, dimmed, className })}
        aria-pressed={selection === 'pick-one' ? active : undefined}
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
