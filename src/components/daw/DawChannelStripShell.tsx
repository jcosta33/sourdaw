import { type HTMLAttributes, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type DawChannelStripShellProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    accentColor?: string;
    selected?: boolean;
};

export const DawChannelStripShell = ({
    accentColor,
    selected = false,
    children,
    ...props
}: DawChannelStripShellProps): ReactElement => (
    <Stack
        align="center"
        gap={1.5}
        shrink={false}
        role="group"
        {...props}
        className={cn(
            'rounded-lg border border-border-soft border-t-[var(--color-light-edge)] bg-[linear-gradient(180deg,var(--color-bg-well)_0%,var(--surface-base)_100%)] p-2 shadow-[0_1px_2px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,249,242,0.03)] outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70',
            selected ? 'border-transparent ring-1 ring-ring' : ''
        )}
    >
        {accentColor !== undefined ? (
            <div className="mb-1 -mt-2 h-1.5 w-full rounded-t-sm" style={{ backgroundColor: accentColor }} />
        ) : null}
        {children}
    </Stack>
);
