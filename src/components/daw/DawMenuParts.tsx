import { type ComponentPropsWithRef, type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';
import {
    MENU_CONTROL_ROW_CLASS_NAME,
    MENU_ENTRY_CLASS_NAME,
    MENU_MARGIN_SLOT_CLASS_NAME,
    MENU_SEPARATOR_CLASS_NAME,
} from '#/utils/Styles/menuShape';

type DawMenuSectionLabelProps = HTMLAttributes<HTMLParagraphElement>;

export const DawMenuSectionLabel = ({ className, children, ...props }: DawMenuSectionLabelProps): ReactElement => (
    <p className={cn('py-1 pl-[26px] pr-2 text-caption font-medium text-text-tertiary', className)} {...props}>
        {children}
    </p>
);

type DawMenuSeparatorProps = HTMLAttributes<HTMLDivElement>;

export const DawMenuSeparator = ({ className, ...props }: DawMenuSeparatorProps): ReactElement => (
    <div className={cn(MENU_SEPARATOR_CLASS_NAME, className)} {...props} />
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
    <div
        className={cn('relative py-1 pl-[26px] pr-2 text-caption', MUTED_ROW_TONE_CLASS_NAMES[tone], className)}
        {...props}
    >
        {children}
    </div>
);

type DawMenuDisabledRowProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    icon?: ReactNode;
};

export const DawMenuDisabledRow = ({ icon, children, ...props }: DawMenuDisabledRowProps): ReactElement => (
    <Row
        gap={2}
        aria-disabled="true"
        {...props}
        className="relative min-h-[26px] cursor-not-allowed py-[5px] pl-[26px] pr-2 text-label-unavailable"
    >
        {icon ? <span className={MENU_MARGIN_SLOT_CLASS_NAME}>{icon}</span> : null}
        <span className="text-caption">{children}</span>
    </Row>
);

type DawMenuButtonProps = ComponentPropsWithRef<'button'> & {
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
            'w-full text-left transition-colors disabled:pointer-events-none disabled:text-label-unavailable',
            MENU_ENTRY_CLASS_NAME,
            tone === 'danger'
                ? 'text-destructive hover:bg-destructive/10'
                : 'text-popover-foreground hover:bg-accent hover:text-accent-foreground',
            active ? 'bg-lit/10 font-medium text-lit' : '',
            className
        )}
        {...props}
    >
        {leadingContent ? <span className={MENU_MARGIN_SLOT_CLASS_NAME}>{leadingContent}</span> : null}
        <Row grow gap={2} className="min-w-0">
            <span className="truncate">{children}</span>
        </Row>
        {(trailingContent ?? shortcut) ? (
            <span className="pl-4 text-caption text-text-tertiary">{trailingContent ?? shortcut}</span>
        ) : null}
    </Row>
);

type DawMenuControlRowProps = {
    label: string;
    children: ReactNode;
};

export const DawMenuControlRow = ({ label, children }: DawMenuControlRowProps): ReactElement => (
    <div className={MENU_CONTROL_ROW_CLASS_NAME}>
        <span className="shrink-0 text-caption text-text-tertiary">{label}</span>
        <div className="min-w-0 grow">{children}</div>
    </div>
);
