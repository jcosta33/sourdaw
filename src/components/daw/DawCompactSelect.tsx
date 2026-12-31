import { type ComponentProps, type MouseEvent, type ReactElement, useId } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type SelectSize = 'micro' | 'sm' | 'md' | 'panel' | 'sidebar' | 'slot';

type SharedSelectProps = Omit<ComponentProps<'select'>, 'size'> & {
    tone?: 'overlay' | 'inset';
    align?: 'left' | 'center' | 'right';
};

/**
 * `md` is the size of a dropdown in a dialog, `panel` in a device panel, `sidebar` in a side panel, `slot` in a
 * row of 26px controls. `inlineLabel` is a short quiet word inside the recess, before the value; it names the
 * control unless the caller does. A `<label>` element doesn't replace that name: pass `aria-label` or
 * `aria-labelledby`. With it, `className` goes to the recess and every other prop to the select.
 */
type DawCompactSelectProps = SharedSelectProps &
    ({ size?: Exclude<SelectSize, 'slot'>; inlineLabel?: never } | { size: 'slot'; inlineLabel?: string });

// No border: an inset shadow is painted inside the border, so a border would leave a light strip above the
// shadow. Its pixel is padding instead, so each size keeps its box. The height is fixed and a select centres
// its text, so no vertical padding is needed; any would clip descenders.
const SIZE_CLASS_NAMES: Record<SelectSize, string> = {
    micro: 'h-5 rounded-sm px-[5px] text-caption',
    sm: 'h-6 rounded-sm px-[9px] text-xs',
    md: 'h-7 rounded-sm px-[9px] text-xs',
    panel: 'h-7 rounded-sm px-[9px] text-xs leading-[1.3]',
    sidebar: 'h-[26px] rounded-sm pl-[9px] text-xs',
    slot: 'h-[26px] rounded-sm pl-[9px] text-xs',
};

const TONE_CLASS_NAMES: Record<NonNullable<SharedSelectProps['tone']>, string> = {
    overlay: 'daw-recess hover:bg-accent',
    inset: 'daw-recess hover:bg-accent',
};

const ALIGN_CLASS_NAMES: Record<NonNullable<SharedSelectProps['align']>, string> = {
    left: 'text-left',
    center: 'text-center',
    right: 'text-right',
};

// Each size's chevron lane and its arrow offset from the right edge. It comes after the caller's className,
// so cn drops any padding-right a caller passes instead of letting it cover the arrow.
const CHEVRON_CLASS_NAMES: Record<SelectSize, string> = {
    micro: 'daw-select-chevron [--select-chevron-inset:6px] pr-[18px]',
    sm: 'daw-select-chevron [--select-chevron-inset:10px] pr-[24px]',
    md: 'daw-select-chevron [--select-chevron-inset:10px] pr-[24px]',
    panel: 'daw-select-chevron [--select-chevron-inset:10px] pr-[24px]',
    sidebar: 'daw-select-chevron [--select-chevron-inset:7px] pr-[23px]',
    slot: 'daw-select-chevron [--select-chevron-inset:8px] pr-[24px]',
};

const SURFACE_CLASS_NAME = cn(
    'cursor-pointer outline-none transition-[background-color,border-color,box-shadow,color]',
    FORCED_EDGE_CLASS_NAME
);

// The arrow is a background image, which no text colour reaches. Forced colours swap in the system arrow.
const DISABLED_VALUE_CLASS_NAME =
    'disabled:text-label-unavailable disabled:[--select-chevron-ink:var(--color-label-unavailable)] forced-colors:disabled:text-[GrayText]';

// The recess of a labelled select wraps the focused element, so it reads focus and disabled from the select.
// Naming the select keeps a disabled option from counting.
const LABELLED_RECESS_CLASS_NAME = cn(
    'group/recess inline-flex max-w-full min-w-0',
    SURFACE_CLASS_NAME,
    'has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring has-[select:disabled]:pointer-events-none',
    'forced-colors:has-[:focus-visible]:outline-2 forced-colors:has-[:focus-visible]:-outline-offset-2 forced-colors:has-[:focus-visible]:outline-[CanvasText]'
);

// The mouse-down event, not the pointer-down one: a finger's pointer-down is no user activation, which the
// picker requires.
const openFromLabel = (event: MouseEvent<HTMLSpanElement>): void => {
    const select = event.currentTarget.nextElementSibling;
    if (event.button !== 0 || !(select instanceof HTMLSelectElement) || select.matches(':disabled')) {
        return;
    }
    event.preventDefault();
    select.focus();
    if ('showPicker' in select) {
        select.showPicker();
    }
};

const LabelledSelect = ({
    label,
    tone,
    align,
    className,
    children,
    ...props
}: SharedSelectProps & {
    label: string;
    tone: NonNullable<SharedSelectProps['tone']>;
    align: NonNullable<SharedSelectProps['align']>;
}): ReactElement => {
    const labelId = useId();
    const isNamedByCaller = props['aria-label'] !== undefined || props['aria-labelledby'] !== undefined;

    return (
        <span
            className={cn(LABELLED_RECESS_CLASS_NAME, 'h-[26px] rounded-sm text-xs', TONE_CLASS_NAMES[tone], className)}
        >
            <span
                id={labelId}
                aria-hidden="true"
                className="flex shrink-0 items-center pr-[6px] pl-[9px] text-text-secondary select-none group-has-[select:disabled]/recess:text-label-unavailable forced-colors:group-has-[select:disabled]/recess:text-[GrayText]"
                onMouseDown={openFromLabel}
            >
                {label}
            </span>
            <select
                {...props}
                aria-labelledby={isNamedByCaller ? props['aria-labelledby'] : labelId}
                className={cn(
                    'min-w-0 flex-1 cursor-pointer bg-transparent text-foreground outline-none',
                    DISABLED_VALUE_CLASS_NAME,
                    ALIGN_CLASS_NAMES[align],
                    CHEVRON_CLASS_NAMES.slot
                )}
            >
                {children}
            </select>
        </span>
    );
};

export const DawCompactSelect = ({
    size = 'sm',
    tone = 'overlay',
    align = 'left',
    inlineLabel,
    className,
    children,
    ...props
}: DawCompactSelectProps): ReactElement => {
    if (inlineLabel !== undefined) {
        return (
            <LabelledSelect {...props} label={inlineLabel} tone={tone} align={align} className={className}>
                {children}
            </LabelledSelect>
        );
    }

    return (
        <select
            className={cn(
                'text-foreground',
                SURFACE_CLASS_NAME,
                'focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none',
                DISABLED_VALUE_CLASS_NAME,
                SIZE_CLASS_NAMES[size],
                TONE_CLASS_NAMES[tone],
                ALIGN_CLASS_NAMES[align],
                className,
                CHEVRON_CLASS_NAMES[size]
            )}
            {...props}
        >
            {children}
        </select>
    );
};
