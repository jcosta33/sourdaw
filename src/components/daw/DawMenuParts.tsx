import { type ButtonHTMLAttributes, type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type DawMenuSectionLabelProps = HTMLAttributes<HTMLParagraphElement>;

export const DawMenuSectionLabel = ({ className, children, ...props }: DawMenuSectionLabelProps): ReactElement => (
    <p className={cn('px-3 py-1 text-caption font-medium text-text-tertiary', className)} {...props}>
        {children}
    </p>
);

type DawMenuSeparatorProps = HTMLAttributes<HTMLDivElement>;

export const DawMenuSeparator = ({ className, ...props }: DawMenuSeparatorProps): ReactElement => (
    <div
        className={cn('mx-1 my-0.5 border-t border-shadow-edge shadow-[0_1px_0_var(--color-light-edge)]', className)}
        {...props}
    />
);

type DawMenuMutedRowProps = HTMLAttributes<HTMLDivElement> & {
    tone?: 'muted' | 'strong';
};

const MUTED_ROW_TONE_CLASS_NAMES: Record<NonNullable<DawMenuMutedRowProps['tone']>, string> = {
    muted: 'text-text-tertiary',
    strong: 'flex items-center gap-1 font-medium text-text-tertiary',
};

export const DawMenuMutedRow = ({
    tone = 'muted',
    className,
    children,
    ...props
}: DawMenuMutedRowProps): ReactElement => (
    <div className={cn('px-2 py-1 text-caption', MUTED_ROW_TONE_CLASS_NAMES[tone], className)} {...props}>
        {children}
    </div>
);

type DawMenuDisabledRowProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    icon?: ReactNode;
};

export const DawMenuDisabledRow = ({ icon, children, ...props }: DawMenuDisabledRowProps): ReactElement => (
    <Row gap={2} aria-disabled="true" {...props} className="cursor-not-allowed px-3 py-2 text-label-unavailable">
        {icon}
        <span className="text-caption">{children}</span>
    </Row>
);

type DawMenuButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    tone?: 'default' | 'danger';
    active?: boolean;
    leadingContent?: ReactNode;
    trailingContent?: ReactNode;
    shortcut?: ReactNode;
};

export const DawMenuButton = ({
    tone = 'default',
    active = false,
    leadingContent,
    trailingContent,
    shortcut,
    className,
    children,
    type = 'button',
    ...props
}: DawMenuButtonProps): ReactElement => (
    <Row
        as="button"
        type={type}
        gap={2}
        className={cn(
            'w-full rounded-sm px-2 py-1.5 text-left text-xs transition-colors disabled:pointer-events-none disabled:text-label-unavailable',
            tone === 'danger'
                ? 'text-destructive hover:bg-destructive/10'
                : 'text-popover-foreground hover:bg-accent hover:text-accent-foreground',
            active ? 'bg-lit/10 font-medium text-lit' : '',
            className
        )}
        {...props}
    >
        <Row grow gap={2} className="min-w-0">
            {leadingContent}
            <span className="truncate">{children}</span>
        </Row>
        {(trailingContent ?? shortcut) ? (
            <span className="pl-4 text-caption text-text-tertiary">{trailingContent ?? shortcut}</span>
        ) : null}
    </Row>
);
