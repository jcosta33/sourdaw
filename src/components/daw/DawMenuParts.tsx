import { type ComponentPropsWithRef, type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';
import {
    MENU_CONTROL_ROW_CLASS_NAME,
    MENU_ENTRY_CLASS_NAME,
    MENU_ENTRY_TONE_CLASS_NAME,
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
        className="relative min-h-[26px] cursor-not-allowed py-[5px] pl-[26px] pr-2 text-label-unavailable forced-colors:text-[GrayText] forced-colors:[&_*]:text-[GrayText]"
    >
        {icon ? <span className={MENU_MARGIN_SLOT_CLASS_NAME}>{icon}</span> : null}
        <span className="text-caption leading-[16px]">{children}</span>
    </Row>
);

type DawMenuButtonProps = ComponentPropsWithRef<'button'> & {
    tone?: 'default' | 'danger';
    active?: boolean;
    leadingContent?: ReactNode;
    trailingContent?: ReactNode;
    shortcut?: ReactNode;
};

type MenuButtonState = {
    tone: 'default' | 'danger';
    active: boolean;
    chosen: boolean;
};

// A row takes the shared tone or a colour of its own, never both, so keyboard focus can't repaint its own colour.
const menuButtonToneClassName = ({ tone, active, chosen }: MenuButtonState): string => {
    const hoverClassName = tone === 'danger' ? 'hover:bg-destructive/10' : 'hover:bg-accent hover:text-text-primary';

    if (active) {
        return cn('bg-lit/10 daw-forced-on text-lit', hoverClassName);
    }

    if (tone === 'danger') {
        return cn('text-destructive', hoverClassName);
    }

    if (chosen) {
        return cn('text-text-primary', hoverClassName);
    }

    return cn(MENU_ENTRY_TONE_CLASS_NAME, 'hover:bg-accent');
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
}: DawMenuButtonProps): ReactElement => {
    // Icons and shortcuts may carry their own colour, so the disabled colour reaches their descendants too.
    const unavailableClassName = props.disabled
        ? 'text-label-unavailable [&_*]:text-label-unavailable forced-colors:text-[GrayText] forced-colors:[&_*]:text-[GrayText]'
        : '';

    const checked = props['aria-checked'];
    const pressed = props['aria-pressed'];
    const chosen = checked === true || checked === 'true' || pressed === true || pressed === 'true';

    return (
        <Row
            as="button"
            type={type}
            gap={2}
            className={cn(
                'w-full text-left transition-colors disabled:pointer-events-none',
                MENU_ENTRY_CLASS_NAME,
                menuButtonToneClassName({ tone, active, chosen }),
                className
            )}
            {...props}
        >
            {leadingContent ? (
                <span className={cn(MENU_MARGIN_SLOT_CLASS_NAME, unavailableClassName)}>{leadingContent}</span>
            ) : null}
            <Row grow gap={2} className="min-w-0">
                <span className="truncate">{children}</span>
            </Row>
            {(trailingContent ?? shortcut) ? (
                <span className={cn('pl-4 text-caption text-text-tertiary', unavailableClassName)}>
                    {trailingContent ?? shortcut}
                </span>
            ) : null}
        </Row>
    );
};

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
