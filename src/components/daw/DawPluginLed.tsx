import { type HTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawPluginLedProps = HTMLAttributes<HTMLDivElement> & {
    tone?:
        'amber' | 'peach' | 'cyan' | 'mint' | 'lavender' | 'danger' | 'neutral' | 'rose' | 'indigo' | 'sage' | 'copper';
};

/** The label and its thin line take the tone. The line is the same shape for every tone, so the label's text carries the meaning. */
const TONE_CLASS_NAMES: Record<NonNullable<DawPluginLedProps['tone']>, string> = {
    amber: 'text-[var(--color-accent-amber)]',
    peach: 'text-[var(--color-accent-peach)]',
    cyan: 'text-[var(--color-accent-cyan)]',
    mint: 'text-[var(--color-accent-mint)]',
    lavender: 'text-[var(--color-accent-lavender)]',
    danger: 'text-[var(--color-state-danger)]',
    neutral: 'text-text-secondary',
    rose: 'text-[var(--color-accent-rose)]',
    // Indigo is too dark to read on the inset ground, so it is mixed as on a lit indigo key.
    indigo: '[--key-light:var(--color-accent-indigo)] [--key-label-tone:70%] text-key-label',
    sage: 'text-[var(--color-accent-sage)]',
    copper: 'text-[var(--color-accent-copper)]',
};

export const DawPluginLed = ({ tone = 'amber', className, children, ...props }: DawPluginLedProps): ReactElement => (
    <div
        className={cn(
            'inline-flex items-center gap-1 rounded-sm border border-shadow-edge bg-surface-inset px-[0.5rem] py-[0.24rem] text-[11px] leading-[0.84rem] uppercase',
            'shadow-[inset_0_-1px_0_currentColor,inset_0_1px_3px_var(--color-recess-cut),0_1px_0_var(--color-light-edge)]',
            TONE_CLASS_NAMES[tone],
            className
        )}
        {...props}
    >
        {children}
    </div>
);
