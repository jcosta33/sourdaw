import { type HTMLAttributes, type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type DawDialogFooterProps = HTMLAttributes<HTMLDivElement> & {
    tone?: 'neutral' | 'warm';
    align?: 'start' | 'between' | 'end';
};

const TONE_CLASS_NAMES: Record<NonNullable<DawDialogFooterProps['tone']>, string> = {
    neutral: 'border-t border-border-soft',
    warm: 'border-t border-lit/25',
};

export const DawDialogFooter = ({
    tone = 'neutral',
    align = 'between',
    className,
    children,
    ...props
}: DawDialogFooterProps): ReactElement => (
    <Row
        data-slot="dialog-footer"
        justify={align}
        gap={2}
        className={cn('px-4 py-3', TONE_CLASS_NAMES[tone], className)}
        {...props}
    >
        {children}
    </Row>
);
