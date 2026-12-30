import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type DawCompactSelectProps = Omit<ComponentProps<'select'>, 'size'> & {
    /** `md` is the size of a dropdown in a dialog, `panel` in a device panel, `sidebar` in a side panel. */
    size?: 'micro' | 'sm' | 'md' | 'panel' | 'sidebar';
    tone?: 'overlay' | 'inset';
    align?: 'left' | 'center' | 'right';
};

// No border: an inset shadow is painted inside the border, so a border would leave a light strip above the
// shadow. Its pixel is padding instead, so each size keeps its box. The height is fixed and a select centres
// its text, so no vertical padding is needed; any would clip descenders.
const SIZE_CLASS_NAMES: Record<NonNullable<DawCompactSelectProps['size']>, string> = {
    micro: 'h-5 rounded-sm px-[5px] text-caption',
    sm: 'h-6 rounded-sm px-[9px] text-xs',
    md: 'h-7 rounded-sm px-[9px] text-xs',
    panel: 'h-7 rounded-sm px-[9px] text-xs leading-[1.3]',
    sidebar: 'h-[26px] rounded-sm pl-[9px] text-xs',
};

const TONE_CLASS_NAMES: Record<NonNullable<DawCompactSelectProps['tone']>, string> = {
    overlay: 'daw-recess hover:bg-accent',
    inset: 'daw-recess hover:bg-accent',
};

const ALIGN_CLASS_NAMES: Record<NonNullable<DawCompactSelectProps['align']>, string> = {
    left: 'text-left',
    center: 'text-center',
    right: 'text-right',
};

// Each size's chevron lane and its arrow offset from the right edge. It comes after the caller's className,
// so cn drops any padding-right a caller passes instead of letting it cover the arrow.
const CHEVRON_CLASS_NAMES: Record<NonNullable<DawCompactSelectProps['size']>, string> = {
    micro: 'daw-select-chevron [--select-chevron-inset:6px] pr-[18px]',
    sm: 'daw-select-chevron [--select-chevron-inset:10px] pr-[24px]',
    md: 'daw-select-chevron [--select-chevron-inset:10px] pr-[24px]',
    panel: 'daw-select-chevron [--select-chevron-inset:10px] pr-[24px]',
    sidebar: 'daw-select-chevron [--select-chevron-inset:7px] pr-[23px]',
};

export const DawCompactSelect = ({
    size = 'sm',
    tone = 'overlay',
    align = 'left',
    className,
    children,
    ...props
}: DawCompactSelectProps): ReactElement => (
    <select
        className={cn(
            'cursor-pointer text-foreground outline-none transition-[background-color,border-color,box-shadow,color]',
            FORCED_EDGE_CLASS_NAME,
            'focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:text-text-secondary forced-colors:disabled:text-[GrayText]',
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
