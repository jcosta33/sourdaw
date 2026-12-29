import { type ReactElement, type ReactNode } from 'react';

import { DawSectionDivider } from '#/components/daw/DawSectionDivider';
import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

/**
 * The only place a browser route chooses its inset and vertical rhythm. New
 * roots rely on the compact panel inset; search restores the prior padded
 * layout for its classic cards.
 */
export const BrowserRouteBody = ({
    children,
    variant = 'default',
}: {
    children: ReactNode;
    variant?: 'default' | 'search';
}): ReactElement => (
    <Stack
        gap={1.5}
        className={variant === 'search' ? 'px-1.5 pt-1.5 pb-4' : undefined}
        data-testid="browser-route-body"
    >
        {children}
    </Stack>
);

type BrowserRouteSectionProps = {
    label: ReactNode;
    startSlot?: ReactNode;
    labelClassName?: string;
    lineClassName?: string;
    children: ReactNode;
};

/** A labelled group of cards, set off from the previous group by one shared gap. */
export const BrowserRouteSection = ({
    label,
    startSlot,
    labelClassName,
    lineClassName,
    children,
}: BrowserRouteSectionProps): ReactElement => (
    <Stack gap={1.5} className="mt-2.5 first:mt-0">
        <DawSectionDivider
            label={label}
            startSlot={startSlot}
            labelClassName={labelClassName}
            lineClassName={lineClassName}
        />
        {children}
    </Stack>
);

/** Trailing, ruled-off content such as the plugin browser or a shortcut row. */
export const BrowserRouteFooter = ({
    children,
    bleedRight = false,
}: {
    children: ReactNode;
    /** Let the footer reach 2px into the right inset so its content matches the prior 203px box. */
    bleedRight?: boolean;
}): ReactElement => (
    <div
        className={cn('mt-1.5 border-t border-border/20 pt-2', bleedRight && '-mr-0.5')}
        data-testid="browser-route-footer"
    >
        {children}
    </div>
);
