import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawCompactSelectProps = Omit<ComponentProps<'select'>, 'size'> & {
    /** `md` is the size of a dropdown in a dialog. */
    size?: 'micro' | 'sm' | 'md';
    tone?: 'overlay' | 'inset';
    align?: 'left' | 'center' | 'right';
};

const SIZE_CLASS_NAMES: Record<NonNullable<DawCompactSelectProps['size']>, string> = {
    micro: 'h-5 rounded-sm px-1 text-caption',
    sm: 'h-6 rounded-sm px-2 py-1 text-xs',
    md: 'h-7 rounded-sm pl-[9px] pr-2 text-xs',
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
            'focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
            SIZE_CLASS_NAMES[size],
            TONE_CLASS_NAMES[tone],
            ALIGN_CLASS_NAMES[align],
            className
        )}
        {...props}
    >
        {children}
    </select>
);
