import { type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { DawEyebrowLabel } from './DawEyebrowLabel';

type DawBlockedStateProps = ClosedProps<{
    title: ReactNode;
    description?: ReactNode;
    eyebrow?: ReactNode;
    icon?: ReactNode;
    summary?: ReactNode;
    action?: ReactNode;
    compact?: boolean;
}>;

export const DawBlockedState = ({
    title,
    description,
    eyebrow,
    icon,
    summary,
    action,
    compact = false,
}: DawBlockedStateProps): ReactElement => (
    <Stack
        align="center"
        justify="center"
        gap={compact ? 2 : 3}
        className={cn('daw-empty-state-surface rounded-md text-center', compact ? 'p-4' : 'p-5')}
    >
        {eyebrow ? (
            <DawEyebrowLabel size="sm" className="text-text-tertiary">
                {eyebrow}
            </DawEyebrowLabel>
        ) : null}
        {icon !== undefined ? <div className="text-text-tertiary">{icon}</div> : null}
        <Stack gap={1}>
            <p className={cn('font-medium text-foreground', compact ? 'text-xs' : 'text-sm')}>{title}</p>
            {description !== undefined ? (
                <p className={cn('leading-relaxed text-muted-foreground', compact ? 'text-caption' : 'text-xs')}>
                    {description}
                </p>
            ) : null}
        </Stack>
        {summary ? (
            <div
                className={cn(
                    'max-w-full rounded-md bg-bg-recess text-text-tertiary shadow-elevation-inset',
                    compact ? 'px-2.5 py-1.5 text-caption' : 'px-3 py-2 text-xs'
                )}
            >
                {summary}
            </div>
        ) : null}
        {action}
    </Stack>
);
