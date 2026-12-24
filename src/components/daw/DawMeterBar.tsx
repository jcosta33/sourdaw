import { type HTMLAttributes, type ReactElement, type Ref } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawMeterBarProps = Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
    fillRef?: Ref<HTMLDivElement>;
    fillClassName?: string;
    trackClassName?: string;
    size?: 'sm' | 'md';
    value?: number;
};

export const DawMeterBar = ({
    fillRef,
    fillClassName,
    trackClassName,
    size = 'md',
    value = 0,
    className,
    ...props
}: DawMeterBarProps): ReactElement => (
    <div
        className={cn(
            'relative overflow-hidden rounded-full bg-bg-well shadow-[0_1px_0_var(--color-light-edge)]',
            // Forced colours override background colours: the outline, which takes no room, and Highlight remain.
            'forced-colors:outline-1 forced-colors:outline-[CanvasText]',
            size === 'sm' ? 'h-1.5' : 'h-2',
            className,
            trackClassName
        )}
        {...props}
    >
        <div
            ref={fillRef}
            className={cn(
                'h-full rounded-full bg-meter-safe transition-[width] duration-150 forced-colors:bg-[Highlight]',
                fillClassName
            )}
            style={{ width: `${String(value)}%` }}
        />
        {/* The segments are painted once over the fill, so a level change only ever moves a width. */}
        <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[inherit] shadow-[inset_0_1px_2px_var(--color-recess-cut)] [background:repeating-linear-gradient(90deg,transparent_0_2px,var(--color-bg-well)_2px_3px)]"
        />
    </div>
);
