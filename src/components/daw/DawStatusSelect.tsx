import { type ComponentProps, type MouseEvent, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { UNAVAILABLE_SELECT_CLASS_NAME } from '#/utils/Styles/unavailableSelect';

import { DawCompactSelect } from './DawCompactSelect';
import { SLOT_BOX_CLASS_NAME, SLOT_LEAD_CLASS_NAME } from './slotLook';

type InlineStatus = {
    text: string;
    tone?: 'success' | 'warning' | 'danger' | 'neutral';
};

type DawStatusSelectProps = Omit<ComponentProps<'select'>, 'size'> & {
    tone?: 'overlay' | 'inset';
    align?: 'left' | 'center' | 'right';
    status?: InlineStatus;
};

const TONE_CLASS_NAMES: Record<NonNullable<DawStatusSelectProps['tone']>, string> = {
    overlay: 'daw-recess hover:bg-accent',
    inset: 'daw-recess hover:bg-accent',
};

const ALIGN_CLASS_NAMES: Record<NonNullable<DawStatusSelectProps['align']>, string> = {
    left: 'text-left',
    center: 'text-center',
    right: 'text-right',
};

const STATUS_TONE_CLASS_NAMES: Record<NonNullable<InlineStatus['tone']>, string> = {
    success: 'text-state-success',
    warning: 'text-state-warning',
    danger: 'text-state-danger',
    neutral: 'text-text-tertiary',
};

const RECESS_CLASS_NAME = cn(
    'group/recess inline-flex max-w-full min-w-0 cursor-pointer outline-none',
    'transition-[background-color,border-color,box-shadow,color]',
    FORCED_EDGE_CLASS_NAME,
    'has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring has-[select:disabled]:pointer-events-none',
    'forced-colors:has-[:focus-visible]:outline-2 forced-colors:has-[:focus-visible]:-outline-offset-2',
    'forced-colors:has-[:focus-visible]:outline-[CanvasText]',
    SLOT_BOX_CLASS_NAME
);

const CHEVRON_CLASS_NAME = cn(
    'daw-select-chevron [--select-chevron-inset:8px] pr-[24px] items-center',
    'group-has-[select:disabled]/recess:[--select-chevron-ink:var(--color-label-unavailable)]'
);

const focusAndOpenSelect = (event: MouseEvent<HTMLElement>, select: Element | null): void => {
    if (event.button !== 0 || !(select instanceof HTMLSelectElement) || select.matches(':disabled')) {
        return;
    }
    event.preventDefault();
    select.focus();
    if ('showPicker' in select) {
        select.showPicker();
    }
};

const openFromStatus = (event: MouseEvent<HTMLSpanElement>): void => {
    focusAndOpenSelect(event, event.currentTarget.previousElementSibling);
};

const openFromRecess = (event: MouseEvent<HTMLSpanElement>): void => {
    if (event.target === event.currentTarget) {
        focusAndOpenSelect(event, event.currentTarget.querySelector('select'));
    }
};

/**
 * A 26px recessed slot select with an optional trailing status word placed before the chevron.
 */
export const DawStatusSelect = ({
    tone = 'inset',
    align = 'left',
    status,
    className,
    children,
    ...props
}: DawStatusSelectProps): ReactElement => {
    if (status === undefined) {
        return (
            <DawCompactSelect {...props} size="slot" tone={tone} align={align} className={className}>
                {children}
            </DawCompactSelect>
        );
    }

    return (
        <span
            role="presentation"
            className={cn(RECESS_CLASS_NAME, TONE_CLASS_NAMES[tone], className, CHEVRON_CLASS_NAME)}
            onMouseDown={openFromRecess}
        >
            <select
                {...props}
                className={cn(
                    'min-w-0 flex-1 cursor-pointer bg-transparent pr-1.5 text-foreground outline-none',
                    'appearance-none forced-colors:appearance-auto',
                    SLOT_LEAD_CLASS_NAME,
                    UNAVAILABLE_SELECT_CLASS_NAME,
                    ALIGN_CLASS_NAMES[align]
                )}
            >
                {children}
            </select>
            <span
                role="presentation"
                className={cn(
                    'flex shrink-0 items-center pr-2 text-[11px] leading-[15px] select-none',
                    STATUS_TONE_CLASS_NAMES[status.tone ?? 'neutral']
                )}
                onMouseDown={openFromStatus}
            >
                {status.text}
            </span>
        </span>
    );
};
