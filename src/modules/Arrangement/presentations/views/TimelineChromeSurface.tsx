import { type ComponentPropsWithRef, type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

type TimelineChromeSurfaceProps = ComponentPropsWithRef<'div'> & {
    tone?: 'band' | 'subtle' | 'slot';
    children?: ReactNode;
};

const TONE_CLASS_NAMES: Record<NonNullable<TimelineChromeSurfaceProps['tone']>, string> = {
    band: 'daw-header-band',
    subtle: 'border-b border-border/30 bg-surface-base',
    slot: 'bg-timeline-header-slot',
};

export const TimelineChromeSurface = ({
    tone = 'band',
    className,
    children,
    ...props
}: TimelineChromeSurfaceProps): ReactElement => (
    <div className={cn('relative w-full shrink-0 overflow-hidden', TONE_CLASS_NAMES[tone], className)} {...props}>
        {children}
    </div>
);
